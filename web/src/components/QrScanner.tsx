/**
 * Camera QR scanner. Uses the native BarcodeDetector where available (Chrome/Android) and
 * falls back to jsQR (lazy-loaded) elsewhere, e.g. iOS Safari.
 */
import type JsQrDecoder from 'jsqr';
import { useEffect, useRef, useState } from 'react';

interface DetectedBarcode {
  rawValue: string;
}
interface BarcodeDetectorLike {
  detect(source: CanvasImageSource): Promise<DetectedBarcode[]>;
}
interface BarcodeDetectorConstructor {
  new (options?: { formats: string[] }): BarcodeDetectorLike;
  getSupportedFormats?(): Promise<string[]>;
}

async function createNativeDetector(): Promise<BarcodeDetectorLike | null> {
  const Detector = (window as unknown as { BarcodeDetector?: BarcodeDetectorConstructor }).BarcodeDetector;
  if (!Detector) return null;
  try {
    const formats = await Detector.getSupportedFormats?.();
    if (formats && !formats.includes('qr_code')) return null;
    return new Detector({ formats: ['qr_code'] });
  } catch {
    return null;
  }
}

type JsQr = typeof JsQrDecoder;

/** jsQR is a CommonJS bundle: depending on the bundler's interop the function is `default` or `default.default`. */
async function loadJsQr(): Promise<JsQr> {
  const loaded = (await import('jsqr')) as { default: JsQr | { default: JsQr } };
  return typeof loaded.default === 'function' ? loaded.default : loaded.default.default;
}

export interface QrScannerProps {
  /** Return true to stop scanning (the code was accepted). */
  onResult: (text: string) => boolean;
  onError: (message: string) => void;
}

export function QrScanner({ onResult, onError }: QrScannerProps) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const callbacks = useRef({ onResult, onError });
  const [starting, setStarting] = useState(true);

  useEffect(() => {
    callbacks.current = { onResult, onError };
  }, [onResult, onError]);

  useEffect(() => {
    let stream: MediaStream | null = null;
    let stopped = false;
    let timer: number | undefined;

    const start = async () => {
      if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
        callbacks.current.onError('The camera needs a secure (https://) connection. Type the code instead.');
        return;
      }
      try {
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false });
      } catch (err) {
        callbacks.current.onError(
          err instanceof DOMException && err.name === 'NotAllowedError'
            ? 'Camera access was denied. Type the code instead.'
            : 'Could not start the camera. Type the code instead.',
        );
        return;
      }
      const video = videoRef.current;
      if (stopped || !video) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      video.srcObject = stream;
      await video.play().catch(() => undefined);
      setStarting(false);

      const detector = await createNativeDetector();
      const jsQR = detector ? null : await loadJsQr();
      // Only the jsQR fallback needs a canvas to read the camera pixels from.
      const canvas = jsQR ? document.createElement('canvas') : null;
      const context = canvas?.getContext('2d', { willReadFrequently: true }) ?? null;

      const scan = async () => {
        if (stopped) return;
        let text: string | null = null;
        try {
          if (video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && video.videoWidth > 0) {
            if (detector) {
              text = (await detector.detect(video))[0]?.rawValue ?? null;
            } else if (jsQR && canvas && context) {
              const scale = Math.min(1, 640 / Math.max(video.videoWidth, video.videoHeight));
              canvas.width = Math.round(video.videoWidth * scale);
              canvas.height = Math.round(video.videoHeight * scale);
              context.drawImage(video, 0, 0, canvas.width, canvas.height);
              const image = context.getImageData(0, 0, canvas.width, canvas.height);
              text = jsQR(image.data, image.width, image.height, { inversionAttempts: 'dontInvert' })?.data ?? null;
            }
          }
        } catch {
          text = null; // transient decode errors: keep scanning
        }
        if (text && callbacks.current.onResult(text)) return;
        timer = window.setTimeout(() => void scan(), 200);
      };
      void scan();
    };

    void start();
    return () => {
      stopped = true;
      window.clearTimeout(timer);
      stream?.getTracks().forEach((track) => track.stop());
    };
  }, []);

  return (
    <div className="scanner">
      <video ref={videoRef} className="scanner-video" playsInline muted aria-label="Camera preview" />
      <div className="scanner-frame" aria-hidden="true" />
      {starting ? <p className="scanner-hint">Starting camera…</p> : <p className="scanner-hint">Point the camera at the QR code on your PC</p>}
    </div>
  );
}
