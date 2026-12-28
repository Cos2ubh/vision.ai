"""Live mode (prototype): music features from whatever this laptop is playing, while it plays.

It listens to the default output device through WASAPI loopback, i.e. the mix Windows hands to the speaker
(before any Bluetooth link), and turns it into show drivers at --rate frames a second. The maths follows the
offline pass (tools/yt.mjs analyze + tools/analyze_features.py), so a live show reads the same kind of numbers
as song.json / drums.json:
  rms        loudness of the newest 2048 samples (as yt.mjs)
  energy     rms over its rolling 99th percentile, 0..1                  (song.json energy)
  bands      24 log bands 40..5000 Hz over their rolling 5..99 percentiles, 0..1   (song.json bands)
  flux       spectral flux minus its 0.5 s median, over its rolling p99, 0..1   (song.json flux)
  vocal      the 300..3400 Hz share over its 8 s floor, 0..1             (song.json vocal)
  onset      > 0 on the frame of an onset's peak (its strength, like song.json accents), else 0
  kick, snare, hat     > 0 on the frame of a hit (0..1, like drums.json), else 0
  tempo, conf, phase, beat   rolling tempo in BPM (0 until found), its confidence 0..1, the position inside
             the current beat 0..1, and beat = 1 on the frame a beat starts
Offline numbers are normalised over the whole song, live ones over the last 30 s of sound (silence skipped), so
the first seconds of a song are rougher. The tempo needs ~4 s of music to lock and, on syncopated songs, can
settle on 3:2, 4:3 or double the felt beat (so does the offline pass); no bars, no sections.

Timing: "t" is when the newest analysed sample left the audio engine, in seconds on this process's clock
(hello.t0_epoch_ms + 1000 * t is the same moment on Date.now()'s clock). A frame leaves ~2 frames after its t
(the hits are picked as peaks, which needs that look-ahead). The listener hears the sound later by the output
latency (over Bluetooth often 150-300 ms), so a show should draw frame t at t + that offset; --delay-ms holds
every frame back that long for a consumer that simply draws the latest frame.

Privacy: the audio only ever exists in a one-second ring buffer in memory. It is never written to disk and
never sent anywhere; only the features leave this process.

Usage (from the repo root):
  .venv\\Scripts\\python.exe -I tools\\listen.py [--seconds N] [--rate 60] [--ws] [--port 8441] [--quiet] [--delay-ms 0]
      JSON lines on stdout: first {"hello": {...}}, then one frame per tick; a {"summary": ...} on stderr at
      the end (frame timing, CPU, RAM). --ws serves the same lines over a WebSocket on 127.0.0.1 (stdlib only;
      pages from other sites are refused).
  .venv\\Scripts\\python.exe -I tools\\listen.py --offset-check [--seconds 20] [--mic NAME]
      While music is playing: how far the sound in the room lags the loopback (the Bluetooth + speaker delay),
      heard through the laptop microphone. Only two onset envelopes are kept; nothing is played.
Needs: pip install PyAudioWPatch   (plus soundcard, to follow a change of the default output device)
"""
import os
os.environ.setdefault('OPENBLAS_NUM_THREADS', '1')    # numpy's BLAS would otherwise reserve ~0.5 GB for its threads
import sys, time, json, argparse, threading, socket, base64, hashlib, ctypes
from collections import deque
from urllib.parse import urlparse
import numpy as np

FFT = 2048                                             # the Web Audio analyser in yt.mjs: fftSize 2048, smoothing 0
EDGES32 = 40 * (11000 / 40) ** (np.arange(33) / 32)    # yt.mjs band edges, Hz
CENTRES = np.sqrt(EDGES32[:-1] * EDGES32[1:])
E24 = np.geomspace(40, 5000, 25)                       # analyze_features.py: the 24 show bands
HIST_S = 30.                                           # seconds of sound the live normalisation remembers
SILENT = 1e-4                                          # rms under this is silence (left out of the normalisation)
LOOKAHEAD_S = .033                                     # hits are picked as peaks, so a frame waits ~2 frames for them


def mask(lo, hi):
    return (CENTRES >= lo) & (CENTRES < hi)


def mean_of(lo, hi):                                   # weights that average the 32 bands with centres in lo..hi
    m = mask(lo, hi).astype(float)
    return m / m.sum()


def median(a):                                         # np.median's overhead is most of a frame's cost
    h = len(a) // 2
    return float(np.partition(a, h)[h])


class Hits:
    """Onset picking on an envelope, after analyze_features.onsets(): a frame is a hit when it stands above the
    median + k * MAD of the last 2 s (and above alpha x their 95th percentile, so the noise floor between hits
    can't fire) and is the largest value from `gap` s before it to `la` frames after it. So each frame is decided
    `la` frames late: a short look-ahead that the output latency hides (tested on local tracks against
    drums.json: kick recall 68% without it, 83% with 2 frames)."""
    def __init__(self, rate, k, gap, alpha, la, win=2.):
        n = int(win * rate) | 1
        self.buf, self.act = deque(maxlen=n), deque(maxlen=n)
        self.k, self.g, self.alpha, self.la, self.n = k, max(1, int(gap * rate)), alpha, la, 0
        self.med = self.mad = self.p95 = 0.
        self.strengths = deque([1.], maxlen=64)

    def step(self, v, active):
        """Takes the newest value; returns the strength of a hit `la` frames back, or 0."""
        self.buf.append(v)
        self.act.append(active)
        self.n += 1
        a = np.fromiter(self.buf, float, len(self.buf))
        if self.n % 2 == 0 or self.n < 4:              # the statistics move slowly: refresh every other frame
            self.med = median(a)
            self.mad = median(np.abs(a - self.med)) + 1e-6
            self.p95 = float(np.partition(a, int(.95 * (len(a) - 1)))[int(.95 * (len(a) - 1))])
        c = len(a) - 1 - self.la
        if c < 1 or len(a) < 10 or not self.act[c]:
            return 0.
        vc = a[c]
        if vc <= max(self.med + self.k * self.mad, self.alpha * self.p95) or vc < a[max(0, c - self.g):].max():
            return 0.
        s = (vc - self.med) / self.mad
        self.strengths.append(s)
        return s

    def scaled(self, s):                               # 0..1 against the recent hits' 95th percentile (drums.json)
        return min(1., s / max(1e-6, float(np.percentile(self.strengths, 95)))) if s else 0.


class Tempo:
    """Rolling tempo and beat phase from the onset envelope: every half second, the autocorrelation of the last 6 s
    (60..180 BPM, leaning towards ~110 like analyze_features.py) gives the period, and a comb over the last 4 s
    gives where the beats fall; a soft phase-locked loop keeps the beat running between estimates.
    Limits (tested on three local songs and a synthetic 117 BPM kick train): the steady train locks in 4 s, at
    the right tempo, with beats within ~10 ms; on syncopated songs it often settles on 3:2 or 4:3 of the felt
    beat, and the phase is then a weak guess. A show should lean on it only while conf is high."""
    def __init__(self, rate):
        self.R = rate
        self.lag = .012 + 1.2 / rate                   # the onset envelope peaks this long after the sound
        self.env = deque(maxlen=int(8 * rate))
        self.lags = np.arange(int(rate * 60 / 180), int(rate * 60 / 60) + 2)
        self.prior = np.exp(-.5 * (np.log2((60 * rate / self.lags) / 110) / .9) ** 2)
        self.period = None                             # frames
        self.next = None                               # time of the next beat
        self.conf, self.cand, self.cand_n, self.n, self.quiet = 0., None, 0, 0, 0.

    def step(self, oe, t, active):
        self.env.append(oe if active else 0.)
        self.n += 1
        self.quiet = 0. if active else self.quiet + 1 / self.R
        if self.quiet > 3:                             # a long silence: the song is over, forget its beat
            self.period = self.next = None
            self.conf = 0.
        beat = 0
        if self.period and self.next is not None:
            P = self.period / self.R
            while t >= self.next:
                self.next += P
                beat = 1
        if self.n % max(1, self.R // 2) == 0 and len(self.env) >= 4 * self.R and active:
            self._estimate(t)
        if not (self.period and self.next is not None):
            return 0., 0., 0., 0
        P = self.period / self.R
        return 60 / P, self.conf, min(1., max(0., 1 - (self.next - t) / P)), beat

    def _estimate(self, t):
        R = self.R
        e = np.array(self.env)[-int(6 * R):]
        e = e - e.mean()
        if float(e @ e) < 1e-9:
            return
        n = len(e)
        f = np.fft.rfft(e, 2 * n)
        ac = np.fft.irfft(f * np.conj(f))[:n]
        ac = ac / ac[0]
        j = int(np.argmax(ac[self.lags] * self.prior))
        L = float(self.lags[j])
        k = int(L)
        if 0 < k < n - 1:                              # parabolic refinement: a frame is 17 ms, a beat ~30 frames
            y0, y1, y2 = ac[k - 1], ac[k], ac[k + 1]
            den = y0 - 2 * y1 + y2
            if den < 0:
                L += float(np.clip(.5 * (y0 - y2) / den, -.5, .5))
        c = float(np.clip(ac[k], 0, 1))
        if self.period is None or abs(L - self.period) / self.period < .06:
            self.period = L if self.period is None else .75 * self.period + .25 * L
            self.cand_n = 0
        else:                                          # a different tempo must win 3 times running (1.5 s)
            if self.cand is not None and abs(L - self.cand) / self.cand < .06:
                self.cand_n += 1
            else:
                self.cand, self.cand_n = L, 1
            if self.cand_n >= 3:
                self.period, self.next, self.cand_n = self.cand, None, 0
        self.conf = .7 * self.conf + .3 * c
        # phase: which offset of a beat comb fits the last 4 s of onsets best (recent beats count more)
        P = self.period
        e = np.array(self.env)[-int(4 * R):]
        n = len(e)
        K = int((n - 1) // P)
        phis = np.arange(0, P, .5)
        pos = n - 1 - phis[:, None] - P * np.arange(K + 1)[None, :]
        val = np.where(pos >= 0, np.interp(pos, np.arange(n), e), 0.)
        phi = phis[int(np.argmax(val @ (.8 ** np.arange(K + 1))))]
        t_beat, Ps = t - phi / R - self.lag, P / R     # the latest beat at or before t
        if self.next is None:
            self.next = t_beat + Ps * (np.floor((t - t_beat) / Ps) + 1)
        else:
            err = ((t_beat - (self.next - Ps)) / Ps + .5) % 1 - .5   # in beats, wrapped to -0.5..0.5
            self.next += .3 * err * Ps


class Features:
    """One frame of show drivers from the newest FFT samples of mono audio. Pure numpy and no I/O: the live
    capture feeds it, and a test can too (from a file decoded in memory)."""
    def __init__(self, sr, rate):
        self.sr, self.R = sr, rate
        x = np.arange(FFT) / FFT                       # the Web Audio analyser's Blackman window
        self.win = (.42 - .5 * np.cos(2 * np.pi * x) + .08 * np.cos(4 * np.pi * x)).astype(np.float32)
        nb = FFT // 2
        lo = np.floor(EDGES32[:-1] / (sr / 2) * nb).astype(int)
        self.hi = np.maximum(lo + 1, np.floor(EDGES32[1:] / (sr / 2) * nb).astype(int))
        self.lo = np.maximum(1, lo)                    # = yt.mjs bandBins
        A = np.zeros((24, 32))                         # 32 -> 24 bands as analyze_features.py does it
        for k in range(24):
            m = np.flatnonzero(mask(E24[k], E24[k + 1]))
            if not len(m):
                m = [int(np.argmin(np.abs(CENTRES - np.sqrt(E24[k] * E24[k + 1]))))]
            A[k, m] = 1 / len(m)
        self.A = A
        self.wk, self.ws1, self.ws2, self.wh = mean_of(35, 150), mean_of(1200, 5000), mean_of(180, 450), mean_of(6000, 11000)
        self.wv, self.wnv = mean_of(300, 3400), (1 - mask(300, 3400)) / (1 - mask(300, 3400)).sum()
        H = int(HIST_S * rate)
        self.H, self.i, self.prev = H, 0, None
        self.h_rms, self.h_oe, self.h_v, self.h_vs = np.zeros(H), np.zeros(H), np.zeros(H), np.zeros(H)
        self.h_b = np.zeros((H, 24))
        self.h_on = np.zeros(H, bool)
        self.fl = deque(maxlen=int(.5 * rate) | 1)
        self.oe1 = self.oe2 = 0.
        self.vs = None
        self.va = 1 - np.exp(-1 / (.15 * rate))        # ~ the 0.3 s box of analyze_features.py
        # first-second defaults, replaced by the rolling percentiles once there is a second of sound
        self.eref, self.fref, self.vref, self.vfloor = .1, 1., 3., 0.
        self.blo, self.bhi = np.full(24, -90.), np.full(24, -30.)
        self.la = max(1, round(LOOKAHEAD_S * rate))    # frames each frame waits for its hits to be decided
        self.on_hits = Hits(rate, 6., .25, .5, self.la)  # k, gap as analyze_features.py; alpha from tests
        self.kick, self.snare, self.hat = Hits(rate, 4., .16, .3, self.la), Hits(rate, 4.5, .14, .3, self.la), Hits(rate, 3.5, .07, .3, self.la)
        self.tempo = Tempo(rate)
        self.pending = deque()

    def db32(self, x):
        """The 32 band levels in dB, as yt.mjs reads them from the analyser (up to a constant offset)."""
        X = np.fft.rfft(np.asarray(x, np.float32)[-FFT:] * self.win)
        p = (X.real ** 2 + X.imag ** 2)[:FFT // 2] / FFT ** 2
        cs = np.concatenate(([0.], np.cumsum(p)))
        return np.maximum(10 * np.log10((cs[self.hi] - cs[self.lo]) / (self.hi - self.lo) + 1e-12), -110)

    def step(self, x, t):
        """Takes the window ending at time t; returns the frame from `la` frames back (None for the first few)."""
        x = np.asarray(x, np.float32)[-FFT:]
        rms = float(np.sqrt(np.mean(x.astype(np.float64) ** 2)))
        active = rms > SILENT
        db = self.db32(x)
        d = np.maximum(db - (self.prev if self.prev is not None else db), 0)
        self.prev = db
        flux = float(d.mean())
        self.fl.append(flux)
        oe = max(0., flux - median(np.fromiter(self.fl, float)))
        oes = .5 * oe + .3 * self.oe1 + .2 * self.oe2  # ~ the hanning(5) smoothing, causal
        self.oe2, self.oe1 = self.oe1, oe
        b24 = self.A @ db
        kick = float(d @ self.wk)
        snare = max(float(d @ self.ws1) * .6 + float(d @ self.ws2) * .4 - .4 * kick, 0.)
        hat = float(d @ self.wh)
        lin = 10 ** (db / 10)
        v = 10 * np.log10(float(lin @ self.wv) + 1e-12) - 10 * np.log10(float(lin @ self.wnv) + 1e-12)
        self.vs = v if self.vs is None else self.vs + self.va * (v - self.vs)
        j = self.i % self.H
        self.h_rms[j], self.h_oe[j], self.h_b[j], self.h_on[j] = rms, oes, b24, active
        self.h_v[j], self.h_vs[j] = self.vs, self.vs - self.vfloor
        self.i += 1
        if self.i % max(1, self.R // 2) == 0:
            self._refs()
        s_on, hk = self.on_hits.step(oe, active), self.kick.step(kick, active)   # hits of the frame la back
        hs, hh = self.snare.step(snare, active), self.hat.step(hat, active)
        tempo, conf, phase, beat = self.tempo.step(oes, t, active)
        c = lambda z: float(min(1., max(0., z)))
        r3 = lambda z: round(float(z), 3)
        self.pending.append({
            't': round(t, 4), 'rms': round(rms, 5),
            'energy': r3(c(rms / self.eref)) if active else 0.,
            'flux': r3(c(oes / self.fref)),
            'bands': np.round(np.clip((b24 - self.blo) / (self.bhi - self.blo), 0, 1), 3).tolist(),
            'vocal': r3(c((self.vs - self.vfloor) / self.vref)) if active else 0.,
            'onset': 0., 'kick': 0., 'snare': 0., 'hat': 0.,
            'tempo': round(tempo, 2), 'conf': r3(conf), 'phase': r3(phase), 'beat': beat,
        })
        if len(self.pending) <= self.la:
            return None
        f = self.pending.popleft()
        f['onset'], f['kick'] = r3(min(1.5, s_on / 12)), r3(self.kick.scaled(hk))
        f['snare'], f['hat'] = r3(self.snare.scaled(hs)), r3(self.hat.scaled(hh))
        return f

    def _refs(self):                                   # the rolling normalisation, every half second
        n = min(self.i, self.H)
        on = self.h_on[:n]
        if on.sum() < self.R:                          # under a second of sound so far
            return
        self.eref = max(float(np.percentile(self.h_rms[:n][on], 99)), .01)
        self.fref = max(float(np.percentile(self.h_oe[:n][on], 99)), .2)
        b = self.h_b[:n][on]
        self.blo = np.percentile(b, 5, 0)
        self.bhi = np.maximum(np.percentile(b, 99, 0), self.blo + 6)
        last8 = (self.i - 1 - np.arange(min(self.i, int(8 * self.R)))) % self.H
        v8 = self.h_v[last8][self.h_on[last8]]
        if len(v8):
            self.vfloor = float(np.percentile(v8, 10))
        self.vref = max(float(np.percentile(self.h_vs[:n][on], 95)), .5)


class Ring:
    """The last n samples, overwritten in place (the only place audio ever lives)."""
    def __init__(self, n):
        self.a, self.n, self.w = np.zeros(n, np.float32), n, 0

    def write(self, x):
        x = x[-self.n:]
        k, e = len(x), self.w + len(x)
        if e <= self.n:
            self.a[self.w:e] = x
        else:
            m = self.n - self.w
            self.a[self.w:], self.a[:k - m] = x[:m], x[m:]
        self.w = e % self.n

    def last(self, k):
        s = self.w - k
        return self.a[s:self.w].copy() if s >= 0 else np.concatenate((self.a[s:], self.a[:self.w]))


class Capture:
    """A WASAPI input through PyAudioWPatch, mixed to mono into a one-second ring: the default output's loopback
    (mic=None), the default microphone (mic='') or the first input whose name contains `mic`."""
    def __init__(self, mic=None):
        import pyaudiowpatch as pa
        self.pa, self.p, self.stream = pa, pa.PyAudio(), None
        try:
            api = self.p.get_host_api_info_by_type(pa.paWASAPI)
            if mic is None:
                out = self.p.get_device_info_by_index(api['defaultOutputDevice'])
                dev = next((d for d in self.p.get_loopback_device_info_generator() if d['name'].startswith(out['name'])), None)
                self.name = out['name']
            else:
                ins = [self.p.get_device_info_by_host_api_device_index(api['index'], i) for i in range(api['deviceCount'])]
                ins = [d for d in ins if d['maxInputChannels'] > 0 and not d.get('isLoopbackDevice')]
                dev = next((d for d in ins if mic and mic.lower() in d['name'].lower()), None) if mic else \
                    self.p.get_device_info_by_index(api['defaultInputDevice'])
                self.name = dev['name'] if dev else mic
            if dev is None:
                raise RuntimeError('no capture device for ' + repr(self.name))
            self.sr, self.ch = int(dev['defaultSampleRate']), int(dev['maxInputChannels'])
            self.ring, self.lock = Ring(self.sr), threading.Lock()
            self.last = self.covered = time.perf_counter()
            self.packets, self.filled, self.gaps = 0, 0., deque(maxlen=60000)
            self.stream = self.p.open(format=pa.paFloat32, channels=self.ch, rate=self.sr, input=True,
                                      input_device_index=dev['index'], frames_per_buffer=0,   # 0: the engine's own period
                                      stream_callback=self._cb)
            self.latency = self.stream.get_input_latency()
        except Exception:
            self.close()
            raise

    def _cb(self, data, n, info, status):
        x = np.frombuffer(data, np.float32)
        if self.ch > 1:
            x = x.reshape(-1, self.ch).mean(1)
        now = time.perf_counter()
        with self.lock:
            self.ring.write(x)
            if self.packets:
                self.gaps.append(now - self.last)
            self.last = self.covered = now
            self.packets += 1
        return None, self.pa.paContinue

    def window(self, now, n=FFT):
        """The newest n samples and when the newest one arrived. With nothing playing, the engine may send no
        packets at all; that counts as silence, so the ring is topped up with zeros after 50 ms."""
        with self.lock:
            idle = now - self.covered
            if idle > .05:
                self.ring.write(np.zeros(min(int(idle * self.sr), self.ring.n), np.float32))
                self.covered = now
                self.filled += idle
            return self.ring.last(n), self.covered

    def alive(self):
        try:
            return bool(self.stream and self.stream.is_active())
        except Exception:
            return False

    def close(self):
        try:
            if self.stream:
                self.stream.stop_stream()
                self.stream.close()
        except Exception:
            pass
        self.stream = None
        try:
            self.p.terminate()
        except Exception:
            pass


class DefaultWatch(threading.Thread):
    """Notices a new default output device (a speaker connecting, say), every 2 s; needs soundcard."""
    def __init__(self):
        super().__init__(daemon=True)
        self.name = None

    def run(self):
        try:
            import soundcard                           # imported here: it sets up COM on this thread only
        except Exception:
            return
        while True:
            try:
                self.name = soundcard.default_speaker().name
            except Exception:
                pass
            time.sleep(2)


def ws_text(s):
    b = s.encode()
    n = len(b)
    head = bytes([0x81, n]) if n < 126 else bytes([0x81, 126]) + n.to_bytes(2, 'big') if n < 65536 else bytes([0x81, 127]) + n.to_bytes(8, 'big')
    return head + b


class WsHub:
    """A minimal WebSocket server (stdlib) on 127.0.0.1 that pushes every line to every client as a text message.
    Any web page may open ws://127.0.0.1, so a browser page whose Origin is not this machine is refused; a
    client that stops reading is dropped instead of holding up the frames."""
    GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

    def __init__(self, port, hello):
        self.clients, self.lock, self.hello = [], threading.Lock(), hello
        self.srv = socket.create_server(('127.0.0.1', port))
        threading.Thread(target=self._accept, daemon=True).start()

    def _accept(self):
        while True:
            try:
                c, _ = self.srv.accept()
            except OSError:
                return
            threading.Thread(target=self._serve, args=(c,), daemon=True).start()

    def _serve(self, c):
        try:
            c.settimeout(3)
            req = b''
            while b'\r\n\r\n' not in req and len(req) < 8192:
                d = c.recv(2048)
                if not d:
                    raise ConnectionError
                req += d
            lines = req.split(b'\r\n\r\n')[0].decode('latin-1').split('\r\n')
            h = {k.strip().lower(): v.strip() for k, _, v in (ln.partition(':') for ln in lines[1:])}
            origin = h.get('origin')
            if h.get('upgrade', '').lower() != 'websocket' or 'sec-websocket-key' not in h or \
                    (origin and urlparse(origin).hostname not in ('127.0.0.1', 'localhost', '::1')):
                c.sendall(b'HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n')
                c.close()
                return
            key = base64.b64encode(hashlib.sha1((h['sec-websocket-key'] + self.GUID).encode()).digest()).decode()
            c.sendall(('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'
                       'Sec-WebSocket-Accept: ' + key + '\r\n\r\n').encode())
            c.settimeout(.05)
            with self.lock:
                c.sendall(ws_text(self.hello))
                self.clients.append(c)
        except Exception:
            c.close()
            return
        buf = b''                                       # the client's own messages are ignored; close and ping answered
        while True:
            try:
                d = c.recv(4096)
                if not d:
                    break
                buf += d
            except socket.timeout:
                continue
            except OSError:
                break
            while len(buf) >= 2:
                op, ln, off = buf[0] & 15, buf[1] & 127, 2
                if ln == 126:
                    ln, off = int.from_bytes(buf[2:4], 'big'), 4
                elif ln == 127:
                    ln, off = int.from_bytes(buf[2:10], 'big'), 10
                off += 4 if buf[1] & 128 else 0
                if len(buf) < off + ln:
                    break
                payload = bytes(buf[off:off + ln])
                if buf[1] & 128:
                    payload = bytes(b ^ buf[off - 4 + i % 4] for i, b in enumerate(payload))
                buf = buf[off + ln:]
                with self.lock:
                    try:
                        if op == 8:
                            c.sendall(b'\x88\x00')
                            buf = None
                            break
                        if op == 9:
                            c.sendall(bytes([0x8A, len(payload)]) + payload)
                    except OSError:
                        buf = None
                        break
            if buf is None:
                break
        self._drop(c)

    def _drop(self, c):
        with self.lock:
            if c in self.clients:
                self.clients.remove(c)
        try:
            c.close()
        except OSError:
            pass

    def send(self, text):
        if not self.clients:
            return
        data = ws_text(text)
        with self.lock:
            clients = list(self.clients)
        for c in clients:
            try:
                with self.lock:
                    c.sendall(data)
            except OSError:
                self._drop(c)


class PMC(ctypes.Structure):
    _fields_ = [(n, ctypes.c_size_t if i > 1 else ctypes.c_uint32) for i, n in enumerate(
        ['cb', 'faults', 'peak', 'ws', 'qpp', 'qp', 'qpnp', 'qnp', 'commit', 'peakcommit'])]


def memory_mb():
    try:
        k = ctypes.WinDLL('kernel32')
        k.GetCurrentProcess.restype = ctypes.c_void_p
        k.K32GetProcessMemoryInfo.argtypes = [ctypes.c_void_p, ctypes.POINTER(PMC), ctypes.c_uint32]
        c = PMC()
        c.cb = ctypes.sizeof(PMC)
        k.K32GetProcessMemoryInfo(k.GetCurrentProcess(), ctypes.byref(c), c.cb)
        return round(c.ws / 2 ** 20, 1), round(c.commit / 2 ** 20, 1)
    except Exception:
        return None, None


def stats_ms(v):
    v = np.asarray(v, float) * 1000
    if not len(v):
        return {}
    return {'median': round(float(np.median(v)), 2), 'p95': round(float(np.percentile(v, 95)), 2),
            'p99': round(float(np.percentile(v, 99)), 2), 'max': round(float(v.max()), 2)}


def envelope_lag(a, b, rate, max_lag=.8):
    """How many seconds envelope b lags envelope a (both sampled on one clock), from their cross-correlation,
    with the peak correlation and its margin over the best lag more than 60 ms away."""
    def prep(v):
        v = np.asarray(v, float)
        k = int(rate) | 1
        v = v - np.convolve(v, np.ones(k) / k, 'same')
        return v / (v.std() + 1e-9)
    a, b = prep(a), prep(b)
    n, L = len(a), int(max_lag * rate)
    c = np.array([float(np.mean(a[:n - l] * b[l:])) for l in range(L + 1)])
    j, d = int(np.argmax(c)), 0.
    if 0 < j < L:
        y0, y1, y2 = c[j - 1:j + 2]
        den = y0 - 2 * y1 + y2
        d = .5 * (y0 - y2) / den if den < 0 else 0.
    far = np.abs(np.arange(L + 1) - j) > .06 * rate
    return (j + d) / rate, float(c[j]), float(c[j] - (c[far].max() if far.any() else 0.))


def offset_check(args):
    rate, secs = 100, args.seconds or 20
    loop, mic = Capture(), Capture(mic=args.mic or '')
    fl, fm = Features(loop.sr, rate), Features(mic.sr, rate)
    band = mask(100, 4000)
    ea, eb, pa_, pb_, ra, rb = [], [], None, None, [], []
    print(f'listening {secs:.0f} s: loopback of "{loop.name}" and microphone "{mic.name}" (envelopes only)', file=sys.stderr)
    t0 = time.perf_counter()
    k = 0
    try:
        while time.perf_counter() - t0 < secs:
            k += 1
            due = t0 + k / rate
            time.sleep(max(0., due - time.perf_counter()))
            now = time.perf_counter()
            xa, xb = loop.window(now)[0], mic.window(now)[0]
            da, db = fl.db32(xa), fm.db32(xb)
            ea.append(float(np.maximum(da - pa_, 0)[band].mean()) if pa_ is not None else 0.)
            eb.append(float(np.maximum(db - pb_, 0)[band].mean()) if pb_ is not None else 0.)
            pa_, pb_ = da, db
            ra.append(float(np.sqrt(np.mean(xa ** 2))))
            rb.append(float(np.sqrt(np.mean(xb ** 2))))
    finally:
        loop.close()
        mic.close()
    lag, corr, margin = envelope_lag(ea, eb, rate)
    fix = mic.latency - loop.latency
    out = {'offset_ms': round(1000 * (lag - fix), 1), 'raw_lag_ms': round(1000 * lag, 1), 'corr': round(corr, 3),
           'margin': round(margin, 3), 'loop_input_latency_ms': round(1000 * loop.latency, 1),
           'mic_input_latency_ms': round(1000 * mic.latency, 1), 'loop_rms': round(float(np.median(ra)), 5),
           'mic_rms': round(float(np.median(rb)), 5), 'device': loop.name, 'mic': mic.name}
    if np.median(ra) < 1e-3:
        out['note'] = 'nothing is playing: start some music (with a clear beat) and run again'
    elif corr < .2 or margin < .05:
        out['note'] = 'weak match: play louder music with a clear beat, closer to the laptop, and run again'
    print(json.dumps(out))


def main():
    ap = argparse.ArgumentParser(description='Live music features from the default output device (WASAPI loopback).')
    ap.add_argument('--seconds', type=float, default=0, help='stop after N seconds (0: run until Ctrl+C)')
    ap.add_argument('--rate', type=int, default=60, help='frames a second (default 60)')
    ap.add_argument('--ws', action='store_true', help='also serve the lines over a WebSocket on 127.0.0.1')
    ap.add_argument('--port', type=int, default=8441)
    ap.add_argument('--quiet', action='store_true', help='no frames on stdout (with --ws)')
    ap.add_argument('--delay-ms', type=float, default=0, help='hold each frame back this long (output latency)')
    ap.add_argument('--offset-check', action='store_true', help='measure the output latency with the microphone')
    ap.add_argument('--mic', default='', help='part of the microphone name for --offset-check (default input otherwise)')
    args = ap.parse_args()
    if args.offset_check:
        return offset_check(args)
    R = max(10, min(120, args.rate))
    watch = DefaultWatch()
    watch.start()
    cap, retry_at, seen = None, 0., None
    try:
        cap = Capture()
    except Exception as e:
        print('listen: no loopback yet (' + str(e) + '), frames carry silence until there is', file=sys.stderr)
    sr = cap.sr if cap else 48000
    feat = Features(sr, R)
    start, epoch = time.perf_counter(), time.time()      # the clock starts once the device is open
    hello = lambda: json.dumps({'hello': {'v': 1, 'rate': R, 'sr': cap.sr if cap else None, 'device': cap.name if cap else None,
        'fft': FFT, 'bands_hz': [round(float(x), 1) for x in E24], 't0_epoch_ms': round(epoch * 1000, 1),
        'delay_ms': args.delay_ms, 'input_latency_ms': round(cap.latency * 1000, 1) if cap else None}}, separators=(',', ':'))
    hub = WsHub(args.port, hello()) if args.ws else None
    out = None if args.quiet else sys.stdout

    def emit(line):
        if out:
            out.write(line + '\n')
            out.flush()
        if hub:
            hub.send(line)
    emit(hello())
    held = deque()
    keep = int(600 * R)                                # timing statistics cover the last 10 minutes
    ticks, computes, ages = deque(maxlen=keep), deque(maxlen=keep), deque(maxlen=keep)
    late, skipped, peak, k, steady = 0, 0, 0., 0, None
    cpu0, period, silence = time.process_time(), 1 / R, np.zeros(FFT, np.float32)
    try:
        while not args.seconds or time.perf_counter() - start < args.seconds:
            k += 1
            due = start + k * period
            wait = due - time.perf_counter()
            if wait > 0:
                time.sleep(wait)
            elif -wait > period:                       # fell more than a frame behind: skip, don't burst
                skipped += int(-wait / period)
                k += int(-wait / period)
            now = time.perf_counter()
            if now - due > .004:
                late += 1
            # follow the default output device (a speaker connecting or dropping out)
            if (cap is None or not cap.alive() or (watch.name and watch.name != seen and watch.name != cap.name)) and now >= retry_at:
                retry_at, seen = now + 2, watch.name
                if cap:
                    cap.close()
                try:
                    cap = Capture()
                    print(f'listen: capturing "{cap.name}" at {cap.sr} Hz', file=sys.stderr)
                    if cap.sr != feat.sr:
                        feat = Features(cap.sr, R)
                    emit(hello())
                    if hub:
                        hub.hello = hello()
                except Exception as e:
                    cap = None
                    print('listen: no loopback (' + str(e)[:120] + '), retrying', file=sys.stderr)
            x, tx = cap.window(now) if cap else (silence, now)
            frame = feat.step(x, tx - start)
            if frame is None:
                continue
            line = json.dumps(frame, separators=(',', ':'))
            done = time.perf_counter()
            computes.append(done - now)
            ages.append(now - start - frame['t'])          # how old the frame's sound is when it leaves
            peak = max(peak, frame['rms'])
            if args.delay_ms > 0:
                held.append((start + frame['t'] + args.delay_ms / 1000, line))
                while held and held[0][0] <= done:
                    emit(held.popleft()[1])
            else:
                emit(line)
            ticks.append(time.perf_counter())
            if steady is None and k >= 2 * R:          # CPU after the start-up imports
                steady = (ticks[-1], time.process_time())
    except (KeyboardInterrupt, BrokenPipeError):
        pass
    wall = time.perf_counter() - start
    cpu = time.process_time() - cpu0
    ws, commit = memory_mb()
    summary = {'summary': {
        'seconds': round(wall, 2), 'rate': R, 'frames': len(ticks), 'frame_interval_ms': stats_ms(np.diff(ticks)),
        'late_over_4ms': late, 'skipped': skipped, 'compute_ms': stats_ms(computes), 'sample_age_ms': stats_ms(ages),
        'cpu_pct_of_one_core': round(100 * cpu / max(wall, 1e-6), 2),
        'cpu_pct_steady': round(100 * (time.process_time() - steady[1]) / max(1e-6, time.perf_counter() - steady[0]), 2) if steady else None,
        'ram_mb': ws, 'commit_mb': commit,
        'peak_rms': peak, 'device': cap.name if cap else None, 'sr': cap.sr if cap else None,
        'packets': cap.packets if cap else 0, 'packet_interval_ms': stats_ms(list(cap.gaps)) if cap else {},
        'silence_filled_s': round(cap.filled, 2) if cap else None,
        'input_latency_ms': round(cap.latency * 1000, 1) if cap else None, 'ws_clients': len(hub.clients) if hub else None}}
    if cap:
        cap.close()
    print(json.dumps(summary), file=sys.stderr)


if __name__ == '__main__':
    main()
