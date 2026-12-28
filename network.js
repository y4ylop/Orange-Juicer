const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
function newCode() {
  return Array.from(crypto.getRandomValues(new Uint8Array(12)), n => alphabet[n % 32]).join("");
}

function safeLink(value) {
  try {
    const url = new URL(value);
    if (["http:", "https:"].includes(url.protocol) && !url.username && !url.password) return url;
  } catch {}
}

function validState(s) {
  return s && typeof s.paused === "boolean" && Number.isFinite(s.time) && s.time >= 0 &&
    Number.isFinite(s.rate) && s.rate > 0 && s.rate <= 16;
}

class Room {
  constructor(name, code) {
    this.host = !code;
    this.code = code || newCode();
    this.owner = "watchroom-" + this.code;
    this.id = this.host ? this.owner : "viewer-" + crypto.randomUUID();
    this.name = name;
    this.connections = new Map();
    this.members = [];
    this.calls = new Set();
    this.started = Date.now();
    this.deadline = setInterval(() => {
      const seconds = Math.floor((Date.now()-this.started)/1000);
      if (seconds >= 20) {
        this.end(this.host ? "No connection. Check your network and retry." :
          "No response. Check the code, keep the host window open and update both extensions.");
      } else {
        joining(this.host ? "Creating room" : this.relay ? "Trying a relay" :
          this.direct ? "Connecting to host" : "Finding room",seconds);
      }
    },1000);
  }

  start() {
    if (this.host) this.backup();
    else this.fallback = setTimeout(() => this.backup(),3500);
    try {
      this.peer = new Peer(this.id);
    } catch {
      this.backup();
      return;
    }
    this.peer.on("open", () => {
      if (this.closed || this.ready || this.direct) return;
      if (this.host) this.openHost();
      else this.connect();
    });
    this.peer.on("connection", c => {
      if (this.host && this.ready && !this.closed) this.accept(c);
      else c.on("open", () => c.close());
    });
    this.peer.on("call", c => this.receiveCall(c));
    this.peer.on("disconnected", () => {
      if (!this.closed) this.retry();
    });
    this.peer.on("error", err => {
      if (this.closed) return;
      if (err.type === "unavailable-id" && this.host) return this.end("Code in use. Create a new room.");
      if (!this.ready) this.backup();
      else if (this.peer.destroyed) notify("Direct media is offline. Check your network.");
    });
  }

  backup() {
    if (this.closed || this.relay || (!this.host && this.ready)) return;
    this.relay = new RoomRelay(this);
    if (!this.host) joining("Trying a relay",Math.floor((Date.now()-this.started)/1000));
  }

  relayReady() {
    if (!this.closed && this.host && !this.ready) this.openHost();
  }

  openHost() {
    if (this.closed || this.ready) return;
    this.admit(this.id,this.name);
    if (this.sharing) sharePage(this,this.sharing);
  }

  retry() {
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => {
      if (this.closed || this.peer.destroyed || !this.peer.disconnected) return;
      try { this.peer.reconnect(); } catch { return; }
      this.retry();
    }, 4000);
  }

  connect() {
    let c;
    try {
      c = this.peer.connect(this.owner, {reliable:true, serialization:"json"});
    } catch {
      return this.backup();
    }
    if (!c) return this.backup();
    this.direct = c;
    this.connections.set(this.owner,c);
    c.on("open", () => {
      if (!this.closed && !this.ready) c.send({type:"hello",name:this.name});
      else c.close();
    });
    c.on("data", msg => {
      if (this.connections.get(this.owner) !== c || this.closed) return;
      if (msg?.type === "roster") {
        this.directReady = true;
        this.relay?.close();
      }
      this.receive(msg);
    });
    const lost = () => {
      if (this.closed || this.connections.get(this.owner) !== c) return;
      if (this.ready) this.end("The host left or disconnected.");
      else this.backup();
    };
    c.on("close",lost);
    c.on("error",lost);
  }

  accept(c) {
    const expire = setTimeout(() => c.close(), 15000);
    const remove = () => {
      clearTimeout(expire);
      if (this.closed || this.connections.get(c.peer) !== c) return;
      this.connections.delete(c.peer);
      this.members = this.members.filter(m => m.id !== c.peer);
      this.roster();
    };
    c.on("close", remove);
    c.on("error", remove);
    c.on("data", msg => {
      if (!c.open || !msg || this.closed) return;
      if (this.connections.get(c.peer) === c) {
        this.publish(c.peer, msg);
        return;
      }
      clearTimeout(expire);
      if (msg.type !== "hello" || typeof msg.name !== "string" || !msg.name.trim() ||
          this.connections.has(c.peer) || c.peer === this.id || this.members.length >= 8) {
        c.send({type:"reject"});
        setTimeout(() => c.close(), 500);
        return;
      }
      this.connections.set(c.peer, c);
      this.admit(c.peer, msg.name.trim().slice(0,24));
      if (this.source) c.send(this.source);
    });
  }

  admit(id, name) {
    this.members.push({id, name, voice:false});
    this.roster();
  }

  roster() {
    this.broadcast({type:"roster", people:this.members});
  }

  broadcast(msg) {
    for (const c of this.connections.values()) if (c.open) c.send(msg);
    this.receive(msg);
  }

  send(msg) {
    if (this.host) this.publish(this.id, msg);
    else this.connections.get(this.owner)?.send(msg);
  }

  publish(id, msg) {
    const member = this.members.find(m => m.id === id);
    if (!member || !msg) return;
    if (msg.type === "voice") {
      member.voice = !!msg.active;
      this.roster();
    } else if (msg.type === "chat" && typeof msg.text === "string" && msg.text.trim()) {
      this.broadcast({type:"chat", id, text:msg.text.slice(0,1000)});
    } else if (msg.type === "control" && this.source?.mode === "sync" &&
               this.source.token === msg.token && validState(msg.state)) {
      const {time,paused,rate} = msg.state;
      this.source.state = {time,paused,rate};
      this.broadcast({type:"control", id, token:msg.token, state:this.source.state});
    }
  }

  setSource(mode, link, state) {
    if (!this.host) return;
    this.source = {type:"source", mode, link, state, token:crypto.randomUUID()};
    this.broadcast(this.source);
  }

  receive(msg) {
    if (this.closed || !msg) return;
    if (msg.type === "reject") return this.end("Room full. Up to 8 people can watch together.");
    if (msg.type === "end") return this.end("The host ended the room.");
    if (msg.type === "roster" && Array.isArray(msg.people)) {
      const previous = this.members;
      this.members = msg.people.slice(0,8).filter(m => typeof m?.id === "string" && typeof m.name === "string")
        .map(m => ({id:m.id, name:m.name.slice(0,24), voice:!!m.voice}));
      if (!this.ready) {
        clearInterval(this.deadline);
        clearTimeout(this.fallback);
        this.ready = true;
        enterRoom();
      }
      for (const m of previous) {
        if (!this.members.some(p => p.id === m.id)) {
          this.dropCalls(m.id);
          eventLine(m.name + " left");
        }
      }
      for (const m of this.members) {
        if (!m.voice) this.dropCalls(m.id,"voice",true);
        if (m.id === this.id || previous.some(p => p.id === m.id)) continue;
        eventLine(m.name + " joined");
        if (this.mic) this.dial(m.id,"voice",this.mic);
        if (this.stream) this.dial(m.id,"tab",this.stream);
      }
      people();
      return;
    }
    if (!this.ready) return;
    if (msg.type === "source" && ["sync","live","idle"].includes(msg.mode)) {
      if (msg.mode === "sync" && !safeLink(msg.link)) return;
      if (!this.host && msg.token === this.source?.token) return;
      this.source = msg;
      sourceChanged();
    }
    if (msg.type === "sample" && !this.host && this.source?.mode === "sync" &&
        this.source.token === msg.token && validState(msg.state)) {
      this.source.state = msg.state;
      playback(msg.state,true);
    }
    const member = this.members.find(m => m.id === msg.id);
    if (!member) return;
    if (msg.type === "chat" && typeof msg.text === "string") post(member, msg.text.slice(0,1000));
    if (msg.type === "control" && this.source?.mode === "sync" &&
        msg.token === this.source.token && validState(msg.state)) {
      this.source.state = msg.state;
      if (msg.id !== this.id) playback(msg.state);
      else drawWatch();
    }
  }

  dial(id, kind, stream) {
    if (!this.peer?.open) return notify("Voice and streaming require a direct media connection.");
    const call = this.peer.call(id, stream, {metadata:{kind}});
    if (call) this.trackCall(call,kind,false);
  }

  receiveCall(call) {
    const kind = call.metadata?.kind;

    const answer = () => {
      const known = this.members.some(m => m.id === call.peer);
      if (this.closed || !known || (kind !== "voice" && !(kind === "tab" && call.peer === this.owner))) {
        call.close();
        return;
      }
      this.dropCalls(call.peer,kind,true);
      this.trackCall(call,kind,true);
      call.answer(new MediaStream());
    };
    if (this.members.some(m => m.id === call.peer)) answer();
    else setTimeout(answer,1200);
  }

  trackCall(call,kind,incoming) {
    const item = {call, kind, incoming};
    this.calls.add(item);
    const cleanup = () => {
      this.calls.delete(item);
      if (item.player) {
        item.player.srcObject = null;
        if (kind === "voice") item.player.remove();
        else item.player.hidden = true;
      }
    };
    call.on("close", cleanup);
    call.on("error", () => {
      cleanup();
      notify("Media connection failed. Try reconnecting.");
    });
    if (!incoming) return;
    call.on("stream", stream => {
      if (!this.calls.has(item)) return;
      if (!item.player) {
        item.player = kind === "tab" ? $("viewer") : document.body.appendChild(new Audio());
        item.player.hidden = false;
      }
      item.player.srcObject = stream;
      item.player.play().catch(() => $("listen").hidden = false);
    });
  }

  dropCalls(id, kind, incoming) {
    for (const item of [...this.calls]) {
      if ((!id || id === item.call.peer) && (!kind || kind === item.kind) &&
          (incoming === undefined || incoming === item.incoming)) item.call.close();
    }
  }

  stopLocal(kind) {
    const stream = kind === "voice" ? this.mic : this.stream;
    if (!stream) return;
    if (kind === "voice") this.mic = null;
    else this.stream = null;
    stream.getTracks().forEach(track => track.stop());
    this.dropCalls(null,kind,false);
    if (this.closed) return;
    if (kind === "voice") this.send({type:"voice",active:false});
    else this.setSource("idle");
  }

  startLocal(kind, stream) {
    if (this.closed) {
      stream.getTracks().forEach(t => t.stop());
      return;
    }
    if (kind === "voice") {
      this.mic = stream;
      this.send({type:"voice",active:true});
    } else {
      this.stream = stream;
      this.setSource("live");
    }
    const track = kind === "voice" ? stream.getAudioTracks()[0] : stream.getVideoTracks()[0];
    track.onended = () => this.stopLocal(kind);
    for (const m of this.members) if (m.id !== this.id) this.dial(m.id,kind,stream);
  }

  end(reason = "") {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.deadline);
    clearTimeout(this.fallback);
    clearTimeout(this.retryTimer);
    if (this.host) for (const c of this.connections.values()) if (c.open) c.send({type:"end"});
    this.stopLocal("voice");
    this.stopLocal("tab");
    this.dropCalls();
    this.relay?.close();
    try { this.peer?.destroy(); } finally { exitRoom(reason); }
  }
}
