const voiceCodec = {codec:"opus", sampleRate:48000, numberOfChannels:1};

function validVoice(frames) {
  return Array.isArray(frames) && frames.length > 0 && frames.length <= 3 &&
    frames.every(f => typeof f === "string" && f.length > 0 && f.length <= 512 && /^[A-Za-z0-9+/]+={0,2}$/.test(f));
}

class VoiceChat {
  constructor(room) {
    this.room = room;
    this.listeners = new Map();
    this.chips = new Map();
    this.context = new AudioContext({sampleRate:48000,latencyHint:"interactive"});
    this.context.onstatechange = () => this.soundPrompt();
    this.resume();
  }

  soundPrompt() {
    if (this.room.closed) return;
    const blocked = this.context.state !== "running" && (this.room.mic || this.room.members.some(m => m.voice));
    $("listen").hidden = !(blocked || this.room.videoBlocked);
  }

  resume() {
    if (this.context.state !== "running") this.context.resume().catch(() => this.soundPrompt());
  }

  async start() {
    const room = this.room;
    if (room.closed || room.mic) return;
    this.resume();
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio:{echoCancellation:true, noiseSuppression:true, autoGainControl:true, channelCount:1}
      });
      if (room.closed) return;
      const track = stream.getAudioTracks()[0];
      if (!track || track.readyState !== "live") throw new Error("No audio track");
      if (!this.worklet) {
        this.worklet = this.context.audioWorklet.addModule("mic.js").catch(err => {
          this.worklet = null;
          throw err;
        });
      }
      await this.worklet;
      if (room.closed || track.readyState !== "live") return;
      const node = new AudioWorkletNode(this.context,"watchroom-mic",{
        numberOfInputs:1, numberOfOutputs:0, channelCount:1, channelCountMode:"explicit"
      });
      const source = this.context.createMediaStreamSource(stream);
      const batch = [];
      const fail = () => {
        if (room.mic !== stream) return;
        this.stop();
        notify("Voice stopped. Click Mic off to reconnect.");
      };
      const codec = new AudioEncoder({
        error:fail,
        output:chunk => {
          if (room.mic !== stream || room.closed || room.members.length < 2) return;
          const bytes = new Uint8Array(chunk.byteLength);
          chunk.copyTo(bytes);
          batch.push(btoa(String.fromCharCode(...bytes)));
          if (batch.length === 3) {
            room.send({type:"audio",frames:batch.splice(0)});
          }
        }
      });
      codec.configure({...voiceCodec,bitrate:24000});
      this.capture = {source,node,codec};
      room.mic = stream;
      this.lastSound = performance.now();
      node.onprocessorerror = fail;
      node.port.onmessage = ({data}) => {
        if (room.mic !== stream || room.closed) return;
        const {level,index,samples} = data;
        if (index % 5 === 0) this.meter(level);
        if (!samples || room.members.length < 2 || codec.encodeQueueSize > 6) return;
        const frame = new AudioData({
          format:"f32",sampleRate:48000,numberOfChannels:1,numberOfFrames:samples.length,
          timestamp:index*20000,data:samples
        });
        try { codec.encode(frame); } catch { fail(); } finally { frame.close(); }
      };
      track.onended = fail;
      track.onmute = () => this.meter(0);
      source.connect(node);
      room.send({type:"voice",active:true});
      people();
      $("micLevel").hidden = false;
      $("micLevel").title = track.label;
      this.meter(0);
      this.soundPrompt();
    } finally {
      if (stream && stream !== room.mic) stream.getTracks().forEach(t => t.stop());
    }
  }

  meter(level) {
    if (level > 0.002) this.lastSound = performance.now();
    $("meter").style.width = Math.min(100, Math.sqrt(level)*200) + "%";
    const track = this.room.mic?.getAudioTracks()[0];
    $("micStatus").textContent = track?.muted ? "Device muted" :
      performance.now()-this.lastSound > 5500 ? "No input · check your mic" :
      this.room.members.length === 1 ? "Waiting for others" : "Your mic";
  }

  sync() {
    const room = this.room;
    for (const [id,speaker] of this.listeners) {
      if (!room.members.some(m => m.id === id && m.voice)) {
        this.listeners.delete(id);
        speaker.close();
      }
    }
    this.soundPrompt();
  }

  hear(id,frames) {
    if (this.context.state !== "running") return this.soundPrompt();
    let speaker = this.listeners.get(id);
    if (!speaker) {
      if (!validVoice(frames)) return;
      speaker = new Speaker(this,id);
      this.listeners.set(id,speaker);
    }
    speaker.push(frames);
  }

  stop() {
    const stream = this.room.mic;
    if (!stream) return;
    this.room.mic = null;
    const {source,node,codec} = this.capture;
    this.capture = null;
    node.port.onmessage = null;
    node.port.close();
    source.disconnect();
    stream.getTracks().forEach(t => t.stop());
    if (codec.state !== "closed") codec.close();
    $("micLevel").hidden = true;
    if (this.room.closed) return;
    people();
    this.room.send({type:"voice",active:false});
    this.soundPrompt();
  }

  close() {
    this.stop();
    for (const speaker of this.listeners.values()) speaker.close();
    this.listeners.clear();
    this.chips.clear();
    this.context.onstatechange = null;
    this.context.close().catch(() => {});
  }
}

class Speaker {
  constructor(chat,id) {
    this.chat = chat;
    this.id = id;
    this.context = chat.context;
    this.offset = 0;
    this.next = 0;
    this.gain = this.context.createGain();
    this.gain.connect(this.context.destination);
    this.decoder = new AudioDecoder({
      output:frame => {
        try {
          if (this.closed || this.context.state !== "running") return;
          const buffer = this.context.createBuffer(1,frame.numberOfFrames,frame.sampleRate);
          frame.copyTo(buffer.getChannelData(0),{planeIndex:0,format:"f32-planar"});
          const play = this.context.createBufferSource();
          play.buffer = buffer;
          play.connect(this.gain);
          const now = this.context.currentTime;
          if (this.next < now) this.next = now + 0.075;
          if (this.next - now > 0.35) return;
          play.start(this.next);
          this.next += buffer.duration;
          const badge = this.chat.chips.get(id);
          if (badge && !badge.classList.contains("speaking")) {
            badge.classList.add("speaking");
            badge.title = "Receiving voice";
          }
          clearTimeout(this.timer);
          this.timer = setTimeout(() => badge?.classList.remove("speaking"),350);
        } finally {
          frame.close();
        }
      },
      error:() => this.fail()
    });
    this.decoder.configure(voiceCodec);
  }

  push(frames) {
    if (!validVoice(frames) || this.decoder.decodeQueueSize > 12) return;
    try {
      for (const frame of frames) {
        const data = Uint8Array.from(atob(frame),x => x.charCodeAt(0));
        this.decoder.decode(new EncodedAudioChunk({type:"key",timestamp:this.offset,data}));
        this.offset += 20000;
      }
    } catch {
      this.fail();
    }
  }

  fail() {
    if (this.closed) return;
    this.close();
    this.chat.listeners.delete(this.id);
    notify("Can’t play voice. Update your browser and rejoin.");
  }

  close() {
    this.closed = true;
    clearTimeout(this.timer);
    if (this.decoder.state !== "closed") this.decoder.close();
    this.gain.disconnect();
  }
}
