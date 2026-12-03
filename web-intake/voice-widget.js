(function () {
  // Where this script was loaded from. On a client's website this is OUR address, so the voice agent talks to us
  // and not to the client's own server. On our own site it is the same address as before.
  const SCRIPT_SRC = (document.currentScript && document.currentScript.src) || '';
  const BASE = SCRIPT_SRC ? new URL(SCRIPT_SRC).origin : '';
  const ENDPOINT = window.AI_VOICE_ENDPOINT || `${BASE}/api/voice-web/turn`;
  const token = localStorage.getItem('aiVoiceSession') || crypto.randomUUID();
  localStorage.setItem('aiVoiceSession', token);

  const ICON_MIC = '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 14a3 3 0 0 0 3-3V5a3 3 0 0 0-6 0v6a3 3 0 0 0 3 3zm5-3a5 5 0 0 1-10 0H5a7 7 0 0 0 6 6.92V21h2v-3.08A7 7 0 0 0 19 11h-2z"/></svg>';
  const ICON_STOP = '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="2"/></svg>';

  const style = document.createElement('style');
  style.textContent = `
    #aiv-btn{position:fixed;bottom:20px;right:88px;height:56px;padding:0 24px 0 18px;display:inline-flex;align-items:center;gap:10px;
      border:2px solid #fff;border-radius:28px;background:#152238;color:#fff;
      font:700 15px/1 Arial,Helvetica,sans-serif;letter-spacing:.2px;cursor:pointer;
      box-shadow:0 0 0 1px #152238,0 6px 18px rgba(21,34,56,.35);z-index:9998;
      transition:background .15s,transform .1s;}
    #aiv-btn svg{width:20px;height:20px;flex:none;}
    #aiv-btn:hover{background:#22385c;}
    #aiv-btn:active{transform:scale(.97);}
    #aiv-btn:focus-visible,#aiv-x:focus-visible,#aiv-retry:focus-visible{outline:3px solid #7fb2ff;outline-offset:3px;}
    #aiv-btn.live{background:#b3412e;box-shadow:0 0 0 1px #b3412e,0 6px 18px rgba(179,65,46,.4);animation:aivring 1.6s ease-out infinite;}
    #aiv-btn.live:hover{background:#9c3524;}
    @keyframes aivring{
      0%{box-shadow:0 0 0 1px #b3412e,0 0 0 0 rgba(179,65,46,.55)}
      100%{box-shadow:0 0 0 1px #b3412e,0 0 0 14px rgba(179,65,46,0)}}

    #aiv-panel{position:fixed;bottom:88px;right:20px;width:290px;max-width:calc(100vw - 40px);background:#fff;border-radius:10px;
      box-shadow:0 8px 32px rgba(0,0,0,.25);display:none;flex-direction:column;overflow:hidden;
      font-family:Arial,Helvetica,sans-serif;z-index:9998;}
    #aiv-panel.open{display:flex;}
    #aiv-head{background:#152238;color:#fff;padding:12px 14px;font-size:.9rem;display:flex;
      justify-content:space-between;align-items:center;}
    #aiv-head button{background:none;border:none;color:#fff;font-size:18px;cursor:pointer;line-height:1;}
    #aiv-note{text-align:center;font-size:.78rem;color:#5e6d66;padding:10px 14px 0;}
    #aiv-orb{height:64px;display:flex;align-items:center;justify-content:center;}
    #aiv-orb div{width:36px;height:36px;border-radius:50%;background:#152238;transition:transform .15s;}
    #aiv-orb.live div{background:#3c6e47;animation:aivp 1.1s ease-in-out infinite;}
    #aiv-orb.think div{background:#b3782c;animation:aivp .6s ease-in-out infinite;}
    @keyframes aivp{0%,100%{transform:scale(1)}50%{transform:scale(1.25)}}

    #aiv-mic{display:flex;align-items:center;justify-content:center;gap:7px;margin:0 14px 8px;padding:6px 10px;
      border-radius:14px;font-size:.78rem;font-weight:700;}
    #aiv-mic .aiv-dot{width:9px;height:9px;border-radius:50%;background:currentColor;flex:none;}
    #aiv-mic.off{background:#eceff2;color:#5e6d66;}
    #aiv-mic.on{background:#e1f1e8;color:#256b4b;}
    #aiv-mic.blocked{background:#f8e3df;color:#9c3524;}

    #aiv-status{text-align:center;font-size:.78rem;color:#5e6d66;padding:0 14px 10px;}
    #aiv-error{margin:0 14px 12px;padding:10px 12px;border-radius:8px;background:#f8e3df;color:#6e2518;font-size:.8rem;line-height:1.45;}
    #aiv-error[hidden]{display:none;}
    #aiv-error p{margin:0;}
    #aiv-retry{margin-top:8px;width:100%;padding:9px 12px;border:none;border-radius:6px;background:#152238;color:#fff;
      font:700 .85rem Arial,Helvetica,sans-serif;cursor:pointer;}
    #aiv-retry:hover{background:#22385c;}
    #aiv-retry[hidden]{display:none;}

    #aiv-log{max-height:150px;overflow-y:auto;padding:0 12px 12px;font-size:.84rem;line-height:1.45;}
    #aiv-log:empty{padding:0;}
    .aiv-m{margin-bottom:8px;padding:7px 11px;border-radius:12px;max-width:88%;}
    .aiv-m.you{background:#152238;color:#fff;margin-left:auto;}
    .aiv-m.bot{background:#f0eee8;color:#152238;}

    @media (prefers-reduced-motion:reduce){
      #aiv-btn.live,#aiv-orb.live div,#aiv-orb.think div{animation:none;}
    }
  `;
  document.head.appendChild(style);

  const btn = document.createElement('button');
  btn.id = 'aiv-btn';
  btn.type = 'button';
  document.body.appendChild(btn);

  const panel = document.createElement('div');
  panel.id = 'aiv-panel';
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-label', 'Voice call with an AI assistant');
  panel.innerHTML = `
    <div id="aiv-head"><span>Talk about your business insurance</span><button id="aiv-x" type="button" aria-label="Close">✕</button></div>
    <div id="aiv-note">You are talking to an AI assistant.</div>
    <div id="aiv-orb"><div></div></div>
    <div id="aiv-mic" class="off"><span class="aiv-dot"></span><span id="aiv-mic-text">Microphone off</span></div>
    <div id="aiv-status" role="status" aria-live="polite">Press "Talk to us" to start.</div>
    <div id="aiv-error" hidden><p id="aiv-error-text"></p><button id="aiv-retry" type="button">Try again</button></div>
    <div id="aiv-log"></div>`;
  document.body.appendChild(panel);

  const orb = panel.querySelector('#aiv-orb');
  const micEl = panel.querySelector('#aiv-mic');
  const micText = panel.querySelector('#aiv-mic-text');
  const statusEl = panel.querySelector('#aiv-status');
  const errBox = panel.querySelector('#aiv-error');
  const errText = panel.querySelector('#aiv-error-text');
  const retryBtn = panel.querySelector('#aiv-retry');
  const log = panel.querySelector('#aiv-log');

  let stream, recorder, chunks = [], audioCtx, listening = false, active = false;
  let silenceTimer = null, maxTimer = null;
  let callId = 0;          // changes every time a call starts or ends, so a late "Allow" click can never start a call that was closed
  let retryAction = null;

  const setStatus = (t, mode) => {
    statusEl.textContent = t;
    orb.className = mode || '';
  };

  // The microphone indicator: off (grey), on (green) or a problem (red).
  function setMic(state, label) {
    micEl.className = state;
    micText.textContent = label || (state === 'on' ? 'Microphone on' : 'Microphone off');
  }

  // The button always says what pressing it does: "Talk to us" to start, "End call" to stop.
  function showButton() {
    if (active) {
      btn.className = 'live';
      btn.innerHTML = ICON_STOP + '<span>End call</span>';
      btn.setAttribute('aria-label', 'End the call');
    } else {
      btn.className = '';
      btn.innerHTML = ICON_MIC + '<span>Talk to us</span>';
      btn.setAttribute('aria-label', 'Talk to us by voice');
    }
  }

  function say(text, who) {
    const d = document.createElement('div');
    d.className = `aiv-m ${who}`;
    d.textContent = text;
    log.appendChild(d);
    log.scrollTop = log.scrollHeight;
  }

  // What went wrong and what to do about it. Browsers differ (some have no padlock), so the text names the icon, not a fixed place.
  const PROBLEMS = {
    blocked: {
      pill: 'Microphone blocked',
      text: 'This website is blocked from using your microphone. Click the icon at the left of the address bar (a padlock or two sliders), set Microphone to Allow, then reload the page.',
      button: 'Reload page', action: () => location.reload()
    },
    dismissed: {
      pill: 'Microphone not allowed',
      text: 'Your browser asked to use the microphone and it was not allowed. Press Try again and choose Allow.',
      button: 'Try again', action: () => startCall()
    },
    system: {
      pill: 'Blocked by your computer',
      text: 'Your computer is not letting this browser use the microphone. Windows: Settings → Privacy & security → Microphone. Mac: System Settings → Privacy & Security → Microphone. Turn it on for your browser, then press Try again.',
      button: 'Try again', action: () => startCall()
    },
    missing: {
      pill: 'No microphone found',
      text: 'No microphone was found. Plug one in or check your sound settings, then press Try again.',
      button: 'Try again', action: () => startCall()
    },
    busy: {
      pill: 'Microphone in use',
      text: 'Another app is using your microphone. Close it, then press Try again.',
      button: 'Try again', action: () => startCall()
    },
    unsupported: {
      pill: 'Voice not available',
      text: 'Voice calls need a secure (https) page and an up-to-date browser. Use the chat instead.',
      button: null, action: null
    },
    other: {
      pill: 'Microphone problem',
      text: 'The microphone did not start. Press Try again, or use the chat instead.',
      button: 'Try again', action: () => startCall()
    }
  };

  function showProblem(kind) {
    const p = PROBLEMS[kind] || PROBLEMS.other;
    setMic('blocked', p.pill);
    setStatus('Voice call not started');
    errText.textContent = p.text;
    retryBtn.hidden = !p.button;
    retryBtn.textContent = p.button || '';
    retryAction = p.action;
    errBox.hidden = false;
  }

  function hideProblem() {
    errBox.hidden = true;
    retryAction = null;
  }

  // Works out which kind of microphone problem this is from the browser's error.
  async function micProblem(err) {
    const name = (err && err.name) || '';
    const msg = String((err && err.message) || '');
    if (/^(NotAllowedError|PermissionDeniedError|SecurityError)$/.test(name)) {
      if (/system/i.test(msg)) return 'system';
      let state = null;
      try { state = (await navigator.permissions.query({ name: 'microphone' })).state; } catch {}
      if (state === 'denied') return 'blocked';
      if (state === 'prompt' || /dismiss/i.test(msg)) return 'dismissed';
      return /denied/i.test(msg) ? 'blocked' : 'dismissed';
    }
    if (/^(NotFoundError|DevicesNotFoundError|OverconstrainedError)$/.test(name)) return 'missing';
    if (/^(NotReadableError|TrackStartError|AbortError)$/.test(name)) return 'busy';
    return 'other';
  }

  // Only one panel at a time: starting a call closes the chat, and opening the chat closes the call.
  function closeChat() {
    const chat = document.getElementById('ai-chat-panel');
    if (chat) chat.classList.remove('open');
  }

  async function startCall() {
    closeChat();
    panel.classList.add('open');
    hideProblem();
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || typeof MediaRecorder === 'undefined') {
      showProblem('unsupported');
      return;
    }
    const myCall = ++callId;
    setMic('off');
    setStatus('Your browser is asking to use the microphone. Click Allow.');
    let s;
    try {
      s = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (err) {
      console.error('mic error:', err);
      if (myCall !== callId) return;
      showProblem(await micProblem(err));
      return;
    }
    if (myCall !== callId) { s.getTracks().forEach(t => t.stop()); return; }   // the panel was closed while the browser was asking
    stream = s;
    active = true;
    setMic('on');
    showButton();
    panel.classList.add('open');
    if (!log.children.length) {
      const greeting = "Hi, I am an AI assistant. What can I help you with? A new quote, a certificate of insurance, or a renewal question?";
      say(greeting, 'bot');
      speak(greeting, null, listen);
    } else {
      listen();
    }
  }

  function endCall() {
    callId++;
    active = false;
    stopTimers();
    listening = false;
    try { recorder && recorder.state !== 'inactive' && recorder.stop(); } catch {}
    try { stream && stream.getTracks().forEach(t => t.stop()); } catch {}
    try { audioCtx && audioCtx.close(); } catch {}
    audioCtx = null;
    window.speechSynthesis && window.speechSynthesis.cancel();
    showButton();
    setMic('off');
    setStatus('Call ended');
  }

  function stopTimers() {
    clearTimeout(silenceTimer); silenceTimer = null;
    clearTimeout(maxTimer); maxTimer = null;
  }

  function listen() {
    if (!active) return;
    chunks = [];
    recorder = new MediaRecorder(stream, { audioBitsPerSecond: 32000 });
    recorder.ondataavailable = e => e.data.size && chunks.push(e.data);
    recorder.onstop = send;
    recorder.start();
    listening = true;
    setStatus('Listening…', 'live');
    watchLevel();
    maxTimer = setTimeout(stopListening, 22000); // hard cap on one utterance
  }

  function stopListening() {
    if (!listening) return;
    listening = false;
    stopTimers();
    try { recorder.state !== 'inactive' && recorder.stop(); } catch {}
  }

  // Stop recording ~1.2s after the person stops making noise.
  function watchLevel() {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    const analyser = audioCtx.createAnalyser();
    analyser.fftSize = 512;
    audioCtx.createMediaStreamSource(stream).connect(analyser);
    const buf = new Uint8Array(analyser.frequencyBinCount);
    let spoke = false;

    (function tick() {
      if (!listening) return;
      analyser.getByteTimeDomainData(buf);
      let sum = 0;
      for (let i = 0; i < buf.length; i++) { const v = (buf[i] - 128) / 128; sum += v * v; }
      const rms = Math.sqrt(sum / buf.length);

      if (rms > 0.035) {
        spoke = true;
        if (silenceTimer) { clearTimeout(silenceTimer); silenceTimer = null; }
      } else if (spoke && !silenceTimer) {
        silenceTimer = setTimeout(stopListening, 1200);
      }
      requestAnimationFrame(tick);
    })();
  }

  async function send() {
    if (!active) return;
    const blob = new Blob(chunks, { type: recorder.mimeType || 'audio/webm' });
    if (blob.size < 2000) return listen(); // nothing was said
    setStatus('Thinking…', 'think');

    const b64 = await new Promise(resolve => {
      const r = new FileReader();
      r.onload = () => resolve(r.result.split(',')[1]);
      r.readAsDataURL(blob);
    });

    let data;
    try {
      const res = await fetch(ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sessionToken: token, audio: b64,
          mimeType: (recorder.mimeType || 'audio/webm').split(';')[0]
        })
      });
      data = await res.json();
    } catch {
      // Say so in the panel and stop, instead of looping silently.
      say("Sorry, I couldn't connect just now. Please use the contact form and we'll get straight back to you.", 'bot');
      endCall();
      setStatus('Connection problem');
      return;
    }

    if (data.empty && !data.transcript) return listen();
    if (data.transcript) say(data.transcript, 'you');
    if (!data.reply) return listen();

    say(data.reply, 'bot');
    speak(data.reply, data.audio, () => (data.done ? endCall() : listen()));
  }

  // Groq audio if the server sent it, otherwise the browser's own free voice.
  function speak(text, audioB64, onDone) {
    setStatus('Speaking…');
    if (audioB64) {
      const audio = new Audio('data:audio/wav;base64,' + audioB64);
      audio.onended = onDone;
      audio.onerror = onDone;
      audio.play().catch(onDone);
      return;
    }
    if (!window.speechSynthesis) return onDone();
    const u = new SpeechSynthesisUtterance(text);
    u.rate = 1.03;
    u.onend = onDone;
    u.onerror = onDone;
    window.speechSynthesis.speak(u);
  }

  document.addEventListener('click', e => {
    if (e.target && e.target.closest && e.target.closest('#ai-chat-bubble') && (active || panel.classList.contains('open'))) {
      endCall();
      hideProblem();
      panel.classList.remove('open');
    }
  });

  btn.addEventListener('click', () => (active ? endCall() : startCall()));
  retryBtn.addEventListener('click', () => { if (retryAction) retryAction(); });
  panel.querySelector('#aiv-x').addEventListener('click', () => { endCall(); hideProblem(); panel.classList.remove('open'); });

  showButton();
})();