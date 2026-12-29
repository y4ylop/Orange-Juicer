const encoder = new TextEncoder();
const decoder = new TextDecoder();

class RoomRelay {
  constructor(room) {
    this.room = room;
    this.peers = new Map();
    this.sequence = 0;
    this.outgoing = Promise.resolve();
    this.incoming = Promise.resolve();
    this.timer = setInterval(() => this.check(), 3000);
    this.start().catch(() => this.failed());
  }

  async start() {
    const digest = async value => new Uint8Array(await crypto.subtle.digest("SHA-256",encoder.encode(value)));
    const topic = await digest("watchroom/topic/" + this.room.code);
    this.prefix = "watchroom/v2/" + Array.from(topic,x => x.toString(16).padStart(2,"0")).join("") + "/";
    const secret = await digest("watchroom/messages/" + this.room.code);
    this.key = await crypto.subtle.importKey("raw",secret,"AES-GCM",false,["encrypt","decrypt"]);
    if (!this.closed) this.open();
  }

  open() {
    if (this.closed) return;
    const client = new Paho.Client("wss://broker.emqx.io:8084/mqtt", "wr-"+crypto.randomUUID().slice(0,18));
    this.client = client;
    client.onConnectionLost = () => this.failed();
    client.onMessageArrived = message => {
      if (message.retained || message.payloadBytes.length > 49152) return;
      this.incoming = this.incoming.then(() => this.read(message.payloadBytes)).catch(() => {});
    };
    client.connect({
      timeout:5, keepAliveInterval:20, mqttVersion:4, useSSL:true,
      onFailure:() => this.failed(),
      onSuccess:() => {
        if (this.closed) return client.disconnect();
        const inbox = this.room.host ? "host" : this.room.id;
        client.subscribe(this.prefix + inbox, {
          timeout:4, onFailure:() => this.failed(),
          onSuccess:() => {
            this.online = true;
            this.room.relayReady();
            this.check();
          }
        });
      }
    });
  }

  failed() {
    if (this.closed) return;
    if (this.online && this.peers.size) notify("Relay interrupted. Reconnecting…");
    this.online = false;
    clearTimeout(this.retry);
    this.retry = setTimeout(() => {
      if (this.client?.isConnected()) {
        this.client.onConnectionLost = () => {};
        this.client.disconnect();
      }
      this.open();
    },3500);
  }

  send(to, body) {
    if (!this.online) return;
    const deadline = body.type === "audio" ? performance.now()+250 : Infinity;
    const topic = this.prefix + to;
    const packet = encoder.encode(JSON.stringify({id:this.room.id, seq:++this.sequence, body}));
    this.outgoing = this.outgoing.then(async () => {
      if (performance.now() > deadline) return;
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const params = {name:"AES-GCM",iv,additionalData:encoder.encode(topic)};
      const data = await crypto.subtle.encrypt(params,this.key,packet);
      const bytes = new Uint8Array(12+data.byteLength);
      bytes.set(iv);
      bytes.set(new Uint8Array(data),12);
      const qos = body.type === "voice" || body.type === "roster" ? 1 : 0;
      if (this.client.isConnected() && performance.now() <= deadline) this.client.send(topic,bytes,qos,false);
    }).catch(() => {});
  }

  async read(bytes) {
    const room = this.room;
    const topic = this.prefix + (room.host ? "host" : room.id);
    const params = {name:"AES-GCM",iv:bytes.slice(0,12),additionalData:encoder.encode(topic)};
    const plain = await crypto.subtle.decrypt(params,this.key,bytes.slice(12));
    const {id,body,seq} = JSON.parse(decoder.decode(plain));
    if (this.closed || room.closed || !body || !Number.isSafeInteger(seq)) return;
    if (room.host) {
      if (!/^viewer-[a-f0-9-]{36}$/.test(id)) return;
      let link = this.peers.get(id);
      if (!link) {
        if (body.type !== "hello" || typeof body.name !== "string" || !body.name.trim()) return;
        if (room.connections.has(id)) return;
        if (room.members.length >= 8) return this.send(id,{type:"reject"});
        link = this.channel(id,id);
        room.accept(link);
      }
      if (seq <= link.seq) return;
      link.seq = seq;
      link.last = Date.now();
      if (body.type === "ping") {
        const member = room.members.find(m => m.id === id);
        if (member && typeof body.voice === "boolean" && member.voice !== body.voice) {
          link.data({type:"voice",active:body.voice});
        } else if (body.revision !== room.revision) {
          link.send({type:"roster",people:room.members,revision:room.revision});
        } else link.send({type:"pong"});
      } else if (body.type === "bye") link.close();
      else if (body.type === "hello" && room.connections.get(id) === link) {
        room.roster();
        if (room.source) link.send(room.source);
      } else link.data(body);
    } else if (id === room.owner && !room.directReady) {
      if (seq <= (this.received || 0)) return;
      this.received = seq;
      this.last = Date.now();
      if (!room.ready && body.type === "roster") {
        const direct = room.connections.get(room.owner);
        room.connections.set(room.owner,this.channel(room.owner,"host"));
        direct?.close();
      }
      if (body.type !== "pong") room.receive(body);
    }
  }

  channel(peer, destination) {
    const handlers = {};
    const link = {
      peer, open:true, relay:true, last:Date.now(), seq:0,
      on:(event,fn) => handlers[event] = fn,
      send:msg => this.send(destination,msg),
      data:msg => handlers.data?.(msg),
      close:() => {
        if (!link.open) return;
        link.open = false;
        this.peers.delete(peer);
        handlers.close?.();
      }
    };
    this.peers.set(peer,link);
    return link;
  }

  check() {
    const room = this.room;
    if (room.host) {
      for (const link of this.peers.values()) if (Date.now()-link.last > 35000) link.close();
    } else if (!room.ready) {
      this.send("host",{type:"hello",name:room.name});
    } else if (!room.directReady) {
      if (Date.now()-this.last > 35000) return room.end("Host stopped responding. Try joining again.");
      this.send("host",{type:"ping",voice:!!room.mic,revision:room.revision});
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.timer);
    clearTimeout(this.retry);
    if (!this.room.host && this.room.ready && !this.room.directReady) this.send("host",{type:"bye"});
    this.outgoing.finally(() => {
      if (this.client?.isConnected()) this.client.disconnect();
    });
  }
}
