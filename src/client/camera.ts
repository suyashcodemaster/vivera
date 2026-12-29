interface BarcodeDetectorLike {
  detect(source: ImageBitmapSource): Promise<Array<{ rawValue: string }>>;
}

interface BarcodeDetectorCtor {
  getSupportedFormats(): Promise<string[]>;
  new (options: { formats: string[] }): BarcodeDetectorLike;
}

export class GateCamera {
  private stream: MediaStream | null = null;
  private video: HTMLVideoElement | null = null;
  private timer: number | null = null;
  private busy = false;
  private paused = false;
  private worker: Worker | null = null;
  private detector: BarcodeDetectorLike | null = null;
  private scratch: HTMLCanvasElement | null = null;
  private nextReqId = 1;
  private torchOn = false;

  hasTorch(): boolean {
    const track = this.stream?.getVideoTracks()[0];
    if (!track || typeof track.getCapabilities !== 'function') return false;
    const caps = track.getCapabilities() as { torch?: boolean };
    return caps.torch === true;
  }

  async toggleTorch(): Promise<boolean> {
    const track = this.stream?.getVideoTracks()[0];
    if (!track || !this.hasTorch()) return false;
    this.torchOn = !this.torchOn;
    await track.applyConstraints({
      advanced: [{ torch: this.torchOn } as MediaTrackConstraintSet],
    });
    return this.torchOn;
  }

  async start(videoEl: HTMLVideoElement, onCode: (qr: string) => void): Promise<void> {
    this.stop();
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('CAMERA_UNAVAILABLE');
    }
    this.stream = await navigator.mediaDevices.getUserMedia({
      video: {
        facingMode: { ideal: 'environment' },
        width: { ideal: 1280 },
        height: { ideal: 720 },
      },
      audio: false,
    });
    this.video = videoEl;
    videoEl.srcObject = this.stream;
    videoEl.setAttribute('playsinline', 'true');
    await videoEl.play();

    // Runtime check for native BarcodeDetector QR support
    const bd = (globalThis as { BarcodeDetector?: BarcodeDetectorCtor }).BarcodeDetector;
    if (bd && typeof bd.getSupportedFormats === 'function') {
      try {
        const formats = await bd.getSupportedFormats();
        if (formats.includes('qr_code')) {
          this.detector = new bd({ formats: ['qr_code'] });
        }
      } catch {
        this.detector = null;
      }
    }

    if (!this.detector) {
      this.worker = new Worker(new URL('./decoder.worker.ts', import.meta.url), { type: 'module' });
      this.scratch = document.createElement('canvas');
    }

    this.paused = false;
    // <= 8 fps (125ms interval), one frame at a time
    this.timer = window.setInterval(() => {
      if (this.paused || this.busy || !this.video || this.video.readyState < 2) return;
      void this.scanFrame(onCode);
    }, 125);
  }

  pause(): void {
    this.paused = true;
  }

  resume(): void {
    this.paused = false;
  }

  stop(): void {
    if (this.timer !== null) {
      window.clearInterval(this.timer);
      this.timer = null;
    }
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
    this.detector = null;
    this.scratch = null;
    if (this.stream) {
      for (const track of this.stream.getTracks()) {
        track.stop();
      }
      this.stream = null;
    }
    if (this.video) {
      this.video.srcObject = null;
      this.video = null;
    }
    this.torchOn = false;
    this.busy = false;
    this.paused = true;
  }

  private async scanFrame(onCode: (qr: string) => void): Promise<void> {
    if (!this.video) return;
    this.busy = true;
    try {
      if (this.detector) {
        const results = await this.detector.detect(this.video);
        const val = results[0]?.rawValue;
        if (val && !this.paused) {
          this.paused = true;
          onCode(val);
        }
        return;
      }
      if (!this.worker || !this.scratch) return;
      const vw = this.video.videoWidth;
      const vh = this.video.videoHeight;
      if (vw === 0 || vh === 0) return;
      const scale = Math.min(1, 720 / Math.max(vw, vh));
      const w = Math.max(1, Math.floor(vw * scale));
      const h = Math.max(1, Math.floor(vh * scale));
      this.scratch.width = w;
      this.scratch.height = h;
      const ctx = this.scratch.getContext('2d', { willReadFrequently: true });
      if (!ctx) return;
      ctx.drawImage(this.video, 0, 0, w, h);
      const imageData = ctx.getImageData(0, 0, w, h);
      const reqId = this.nextReqId++;
      const text = await new Promise<string | null>((resolve) => {
        const worker = this.worker;
        if (!worker) return resolve(null);
        const onMsg = (ev: MessageEvent<{ id: number; text: string | null }>) => {
          if (ev.data.id === reqId) {
            worker.removeEventListener('message', onMsg);
            resolve(ev.data.text);
          }
        };
        worker.addEventListener('message', onMsg);
        worker.postMessage({ id: reqId, width: w, height: h, buffer: imageData.data.buffer }, [
          imageData.data.buffer,
        ]);
      });
      if (text && !this.paused) {
        this.paused = true;
        onCode(text);
      }
    } catch {
      // Ignore single-frame decode errors
    } finally {
      this.busy = false;
    }
  }
}
